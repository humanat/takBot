const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const Module = require("module");
const { EventEmitter } = require("events");
const { PermissionsBitField } = require("discord.js");
const paths = require("../paths");
const util = require("../util");
const h = require("./helpers");
const { gameEvents } = require("../events");
const { createRemoteMessage, runRemote } = require("../remote");
const { startGame } = require("../commands/tak");
const mirror = require("../mirror/index");
const seeks = require("../seeks");

const alice = () => h.fakeMember("111", "Alice");
const bob = () => h.fakeMember("222", "Bob");
const cy = () => h.fakeMember("333", "Cy");
const OPTIONS = { size: 5, komi: 2, color: "white" };
const UNAVAILABLE = { error: "Seek unavailable" };
const NO_THREAD = {
  error: "I wasn't able to create a new channel.",
  madeThread: false,
};

function setup(t) {
  h.useTempRoot(t);
  // Nothing on disk, so this forgets the last test's seeks
  seeks.load();
  const events = [];
  const listener = (event) => events.push(event);
  gameEvents.on("seek", listener);
  t.after(() => gameEvents.off("seek", listener));

  const home = h.fakeChannel("500", "tak-challenges");
  const channels = new Map([[home.id, home]]);
  // The server's members, as Discord has them now
  const members = new Map([alice(), bob(), cy()].map((m) => [m.id, m]));
  home.guild = {
    members: {
      async fetch({ user, force }) {
        assert.strictEqual(force, true);
        if (!members.has(user)) throw h.discordError(10007);
        return members.get(user);
      },
    },
  };
  const client = {
    channels: {
      async fetch(id) {
        if (!channels.has(id)) throw h.discordError(10003);
        return channels.get(id);
      },
    },
  };
  const post = (params = OPTIONS, member = alice(), channel = home) =>
    seeks.post({ channel, member, params });
  const join = (id, member = bob()) => seeks.join({ id, member, client });
  const message = (seek) => home.messages.fetch(seek.messageId);
  const kinds = () => events.map(({ kind }) => kind);
  return {
    home,
    channels,
    members,
    client,
    events,
    kinds,
    post,
    join,
    message,
  };
}

const onDisk = () => JSON.parse(fs.readFileSync(paths.seeksFile(), "utf8"));
const customIds = (components) =>
  components.flatMap((row) => row.toJSON().components.map((b) => b.custom_id));

// The module as a new process has it: no seeks and no claims in memory
function restarted() {
  const file = require.resolve("../seeks");
  const running = require.cache[file];
  delete require.cache[file];
  try {
    const fresh = require("../seeks");
    fresh.load();
    return fresh;
  } finally {
    require.cache[file] = running;
  }
}

test("a seek is posted with who is looking, its options and two buttons", async (t) => {
  const { home, events, post } = setup(t);
  const { seek } = await post({ size: 5, komi: 2, tps: null });
  assert.strictEqual(home.sent.length, 1);
  const [sent] = home.sent;
  assert.strictEqual(sent.content, "Alice is looking for a game: 5x5, komi 2");
  assert.deepStrictEqual(sent.allowedMentions, { parse: [] });
  assert.deepStrictEqual(customIds(sent.components), [
    `seek:join:${seek.id}`,
    `seek:cancel:${seek.id}`,
  ]);
  assert.deepStrictEqual(seek, {
    id: seek.id,
    guildId: "g1",
    channelId: "500",
    messageId: "1",
    posterId: "111",
    posterName: "Alice",
    posterAvatar: "111.png?size=128",
    params: { size: 5, komi: 2 },
    isPublic: true,
    createdAt: seek.createdAt,
    expiresAt: seek.createdAt + 6048e5,
  });
  assert.deepStrictEqual(onDisk(), [seek]);
  assert.deepStrictEqual(events, [{ seek, kind: "posted" }]);
  assert.strictEqual(seeks.get(seek.id), seek);
  assert.strictEqual(seeks.byMessage("1"), seek);
  assert.strictEqual(seeks.openFor("g1", "111"), seek);
  assert.strictEqual(seeks.openFor("g2", "111"), undefined);
});

test("a name can't format a seek's message", async (t) => {
  const { home, post } = setup(t);
  await post({}, h.fakeMember("111", "**A** [x](http://y)"));
  assert.ok(!home.sent[0].content.includes("**A**"));
  assert.ok(home.sent[0].content.includes("\\[x]"));
});

test("a seek can't be posted in a thread or a game's channel", async (t) => {
  const { events, post } = setup(t);
  const thread = h.fakeChannel("600", "", { isThread: true });
  const old = h.fakeChannel("700", "Ann-🆚-Bob");
  h.seedGame(old);
  // A voice channel's chat, say, can't have threads
  const voice = h.fakeChannel("800");
  delete voice.threads;
  for (const channel of [thread, old, voice]) {
    assert.deepStrictEqual(await post(OPTIONS, alice(), channel), {
      error: "Post it in a regular channel",
    });
    assert.deepStrictEqual(channel.sent, []);
  }
  assert.ok(!fs.existsSync(paths.seeksFile()));
  assert.deepStrictEqual(events, []);
});

test("a second seek is refused, with a link to the first", async (t) => {
  const { home, post } = setup(t);
  await post();
  assert.deepStrictEqual(await post(), {
    error:
      "You already have an open game: https://discord.com/channels/g1/500/1",
    reason: "You already have an open game",
  });
  assert.strictEqual(home.sent.length, 1);
  assert.strictEqual(onDisk().length, 1);
  // Someone else's is no obstacle
  assert.ok((await post(OPTIONS, bob())).seek);
});

test("two seeks posted at once by one person make one", async (t) => {
  const { home, post } = setup(t);
  const [first, second] = await Promise.all([post(), post()]);
  assert.ok(first.seek);
  assert.strictEqual(second.reason, "You already have an open game");
  assert.strictEqual(home.sent.length, 1);
});

test("a seek with bad options is refused as /tak would", async (t) => {
  const { home, post } = setup(t);
  assert.deepStrictEqual(await post({ size: 9 }), {
    error: "Invalid board size.",
  });
  assert.deepStrictEqual(home.sent, []);
  assert.ok(!fs.existsSync(paths.seeksFile()));
  // and doesn't count as one
  assert.ok((await post()).seek);
});

test("a seek that can't be sent isn't kept", async (t) => {
  const { home, events, post } = setup(t);
  t.mock.method(console, "error", () => {});
  const send = t.mock.method(home, "send", async () => {
    throw h.discordError(50013);
  });
  assert.deepStrictEqual(await post(), { error: "Something went wrong." });
  assert.deepStrictEqual(seeks.all(), []);
  assert.deepStrictEqual(events, []);
  send.mock.restore();
  assert.ok((await post()).seek);
});

test("a seek that can't be saved isn't left open", async (t) => {
  const { home, events, post } = setup(t);
  t.mock.method(console, "error", () => {});
  const rename = t.mock.method(fs, "renameSync", () => {
    throw new Error("disk full");
  });
  assert.deepStrictEqual(await post(), { error: "Something went wrong." });
  rename.mock.restore();
  assert.deepStrictEqual(seeks.all(), []);
  assert.deepStrictEqual(events, []);
  assert.deepStrictEqual((await home.messages.fetch("1")).components, []);
});

test("joining starts the game a challenge would have", async (t) => {
  const { home, events, kinds, post, join, message } = setup(t);
  const { seek } = await post();
  const out = await join(seek.id);
  const thread = home.createdThreads[0];
  assert.strictEqual(thread.name, "Alice-🆚-Bob");
  assert.deepStrictEqual(thread.addedMembers, ["111", "222"]);
  const game = util.getGameData({ channel: thread });
  assert.deepStrictEqual(out, {
    gameId: game.gameId,
    channelId: thread.id,
    madeThread: true,
  });

  const elsewhere = h.fakeChannel("501");
  await runRemote(
    (msg) => startGame(msg, bob(), OPTIONS),
    createRemoteMessage({ channel: elsewhere, member: alice() }),
  );
  const challenge = util.getGameData({ channel: elsewhere.createdThreads[0] });
  assert.deepStrictEqual(
    { ...game, gameId: null },
    { ...challenge, gameId: null },
  );

  assert.deepStrictEqual((await message(seek)).edits, [
    {
      content: `Alice vs Bob: <#${thread.id}>`,
      components: [],
      allowedMentions: { parse: [] },
    },
  ]);
  assert.ok(
    thread.sent[0].content.startsWith("Bob joined <@111>'s game. "),
    thread.sent[0].content,
  );
  assert.deepStrictEqual(thread.sent[0].allowedMentions, { users: ["111"] });
  assert.deepStrictEqual(kinds(), ["posted", "joined"]);
  assert.deepStrictEqual(events[1].seek, {
    ...seek,
    gameId: game.gameId,
    joinedName: "Bob",
  });
  assert.deepStrictEqual(onDisk(), []);
  assert.strictEqual(seeks.get(seek.id), undefined);
});

test("two joins at once start one game", async (t) => {
  const { home, kinds, post, join } = setup(t);
  const { seek } = await post();
  const [first, second] = await Promise.all([
    join(seek.id),
    join(seek.id, cy()),
  ]);
  assert.ok(first.gameId);
  assert.deepStrictEqual(second, UNAVAILABLE);
  assert.strictEqual(home.createdThreads.length, 1);
  assert.deepStrictEqual(kinds(), ["posted", "joined"]);
  assert.deepStrictEqual(await join(seek.id, cy()), UNAVAILABLE);
});

test(
  "while a game is starting, nothing else can take, cancel or expire its seek",
  { timeout: 5000 },
  async (t) => {
    const { home, client, kinds, post, join } = setup(t);
    const { seek } = await post();
    const create = home.threads.create;
    let making;
    const reached = new Promise((resolve) => (making = resolve));
    let release;
    const held = new Promise((resolve) => (release = resolve));
    home.threads.create = async (options) => {
      making();
      await held;
      return create(options);
    };
    const first = join(seek.id);
    await reached;
    assert.deepStrictEqual(await join(seek.id, cy()), UNAVAILABLE);
    assert.deepStrictEqual(
      await seeks.cancel({ id: seek.id, memberId: "111", client }),
      UNAVAILABLE,
    );
    await seeks.expire(client, seek.expiresAt);
    release();
    assert.ok((await first).gameId);
    assert.strictEqual(home.createdThreads.length, 1);
    assert.deepStrictEqual(kinds(), ["posted", "joined"]);
  },
);

test("a join that can't start leaves the seek open", async (t) => {
  const { home, kinds, post, join, message } = setup(t);
  t.mock.method(console, "error", () => {});
  const { seek } = await post();
  const create = home.threads.create;
  home.threads.create = async () => {
    throw new Error("no threads");
  };
  assert.deepStrictEqual(await join(seek.id), NO_THREAD);
  // Nobody is told of a join
  assert.strictEqual(home.sent.length, 1);
  assert.deepStrictEqual(kinds(), ["posted"]);
  assert.deepStrictEqual((await message(seek)).edits, []);
  assert.deepStrictEqual(onDisk(), [seek]);

  home.threads.create = create;
  assert.ok((await join(seek.id, cy())).gameId);
});

test("a join whose players can't be added to the thread leaves the seek open", async (t) => {
  for (const failing of ["111", "222"]) {
    await t.test(`adding ${failing} fails`, async (t) => {
      const { home, kinds, post, join, message } = setup(t);
      t.mock.method(console, "error", () => {});
      const { seek } = await post();
      const create = home.threads.create;
      home.threads.create = (options) => {
        const thread = create(options);
        const add = thread.members.add;
        thread.members.add = async (id) => {
          if (id === failing) throw h.discordError(50001);
          return add(id);
        };
        return thread;
      };
      assert.deepStrictEqual(await join(seek.id), {
        ...NO_THREAD,
        madeThread: true,
      });
      const [thread] = home.createdThreads;
      assert.strictEqual(thread.deleted, true);
      assert.deepStrictEqual(thread.sent, []);
      // Only the seek: nobody is told of a join
      assert.strictEqual(home.sent.length, 1);
      assert.deepStrictEqual((await message(seek)).edits, []);
      assert.deepStrictEqual(kinds(), ["posted"]);
      assert.deepStrictEqual(onDisk(), [seek]);

      home.threads.create = create;
      assert.ok((await join(seek.id, cy())).gameId);
    });
  }
});

test("a seek whose poster has left the server is closed, not joined", async (t) => {
  const { home, members, kinds, post, join, message } = setup(t);
  const { seek } = await post();
  members.delete("111");
  assert.deepStrictEqual(await join(seek.id), UNAVAILABLE);
  assert.deepStrictEqual(home.createdThreads, []);
  assert.deepStrictEqual(kinds(), ["posted", "gone"]);
  assert.deepStrictEqual(onDisk(), []);
  const { content, components } = await message(seek);
  assert.strictEqual(content, "Alice's open game was cancelled.");
  assert.deepStrictEqual(components, []);
});

test("a joined game has the poster's name as it is now", async (t) => {
  const { home, members, post, join, message } = setup(t);
  const { seek } = await post();
  members.set("111", h.fakeMember("111", "Alicia"));
  await join(seek.id);
  const [thread] = home.createdThreads;
  assert.strictEqual(thread.name, "Alicia-🆚-Bob");
  assert.strictEqual(util.getGameData({ channel: thread }).player1, "Alicia");
  assert.strictEqual(
    (await message(seek)).content,
    `Alicia vs Bob: <#${thread.id}>`,
  );
});

test("a poster who can't be looked up just now is still joined", async (t) => {
  const { home, post, join } = setup(t);
  t.mock.method(console, "error", () => {});
  const { seek } = await post();
  home.guild.members.fetch = async () => {
    throw new Error("Discord is down");
  };
  assert.ok((await join(seek.id)).gameId);
  assert.strictEqual(home.createdThreads[0].name, "Alice-🆚-Bob");
});

test(
  "a seek is joined as soon as its game is saved",
  { timeout: 5000 },
  async (t) => {
    const { home, kinds, post, join } = setup(t);
    const { seek } = await post();
    let release;
    let waiting;
    const reached = new Promise((resolve) => (waiting = resolve));
    t.mock.method(mirror, "prepareChannel", () => {
      waiting();
      return new Promise((resolve) => (release = resolve));
    });
    const joined = join(seek.id);
    await reached;
    assert.deepStrictEqual(onDisk(), []);
    assert.deepStrictEqual(kinds(), ["posted", "joined"]);
    assert.ok(util.isGameOngoing({ channel: home.createdThreads[0] }));
    release();
    assert.ok((await joined).gameId);
    assert.deepStrictEqual(kinds(), ["posted", "joined"]);
  },
);

test("a seek whose message is deleted as its game starts is gone, then joined", async (t) => {
  const { home, events, kinds, post, join } = setup(t);
  const { seek } = await post();
  const create = home.threads.create;
  home.threads.create = async (options) => {
    home.messages.delete(seek.messageId);
    await seeks.drop(seek.id);
    return create(options);
  };
  const { gameId } = await join(seek.id);
  assert.ok(gameId);
  assert.deepStrictEqual(kinds(), ["posted", "gone", "joined"]);
  assert.strictEqual(events[2].seek.gameId, gameId);
  assert.deepStrictEqual(seeks.all(), []);
});

test("nobody joins their own seek; a bot can't join", async (t) => {
  const { home, post, join } = setup(t);
  const { seek } = await post();
  assert.deepStrictEqual(await join(seek.id, alice()), {
    error: "That's your own game",
  });
  const bot = h.fakeMember("999", "Robot");
  bot.user.bot = true;
  assert.deepStrictEqual(await join(seek.id, bot), {
    error:
      "Sorry, I don't know how to play yet. I just facilitate games. Challenge someone else!",
  });
  assert.deepStrictEqual(home.createdThreads, []);
  assert.ok((await join(seek.id)).gameId);
});

test("the poster cancels; anyone else is refused", async (t) => {
  const { client, kinds, post, join, message } = setup(t);
  const { seek } = await post();
  const cancel = (memberId) => seeks.cancel({ id: seek.id, memberId, client });
  assert.deepStrictEqual(await cancel("222"), {
    error: "Only whoever posted it can cancel it.",
  });
  assert.strictEqual(seeks.get(seek.id), seek);
  assert.deepStrictEqual(await cancel("111"), {});
  const { content, components } = await message(seek);
  assert.strictEqual(content, "Alice's open game was cancelled.");
  assert.deepStrictEqual(components, []);
  assert.deepStrictEqual(onDisk(), []);
  assert.deepStrictEqual(kinds(), ["posted", "cancelled"]);
  assert.deepStrictEqual(await cancel("111"), UNAVAILABLE);
  assert.deepStrictEqual(await join(seek.id), UNAVAILABLE);
});

test("a seek expires after seven days", async (t) => {
  const { client, kinds, post, message } = setup(t);
  const { seek } = await post();
  const due = seek.createdAt + seeks.SEEK_TTL_MS;
  await seeks.expire(client, due - 1);
  assert.deepStrictEqual((await message(seek)).edits, []);
  assert.strictEqual(seeks.get(seek.id), seek);
  await seeks.expire(client, due);
  const { content, components } = await message(seek);
  assert.strictEqual(content, "Alice's open game expired.");
  assert.deepStrictEqual(components, []);
  assert.deepStrictEqual(onDisk(), []);
  assert.deepStrictEqual(kinds(), ["posted", "expired"]);
});

test("a seek past its time can't be joined, nor stop another, before it's closed", async (t) => {
  const { home, post, join } = setup(t);
  const { seek } = await post();
  const now = t.mock.method(Date, "now", () => seek.expiresAt);
  assert.deepStrictEqual(await join(seek.id), UNAVAILABLE);
  assert.deepStrictEqual(home.createdThreads, []);
  assert.ok((await post()).seek);
  now.mock.restore();
});

test("seeks survive a restart", async (t) => {
  const { client, home, post } = setup(t);
  const { seek } = await post();
  const fresh = restarted();
  assert.deepStrictEqual(fresh.all(), [seek]);
  const out = await fresh.join({ id: seek.id, member: bob(), client });
  assert.strictEqual(out.channelId, home.createdThreads[0].id);
  assert.deepStrictEqual(onDisk(), []);
});

test(
  "a crash while a game is starting leaves its seek to join or cancel",
  { timeout: 5000 },
  async (t) => {
    const { client, home, post, join } = setup(t);
    const { seek } = await post();
    const create = home.threads.create;
    let making;
    const reached = new Promise((resolve) => (making = resolve));
    // Never answered: the process dies here
    home.threads.create = () => {
      making();
      return new Promise(() => {});
    };
    join(seek.id);
    await reached;
    home.threads.create = create;
    assert.deepStrictEqual(onDisk(), [seek]);
    assert.deepStrictEqual(
      await restarted().cancel({ id: seek.id, memberId: "111", client }),
      {},
    );
    fs.writeFileSync(paths.seeksFile(), JSON.stringify([seek]));
    const out = await restarted().join({ id: seek.id, member: bob(), client });
    assert.ok(out.gameId);
  },
);

test("a write cut short leaves the seeks that were saved", async (t) => {
  const { post } = setup(t);
  t.mock.method(console, "error", () => {});
  const { seek } = await post();
  const write = fs.writeFileSync;
  const cut = t.mock.method(fs, "writeFileSync", (file, data) => {
    write(file, data.slice(0, 5));
    throw new Error("cut short");
  });
  await post(OPTIONS, bob());
  cut.mock.restore();
  assert.deepStrictEqual(restarted().all(), [seek]);
});

test("a removal that couldn't be saved is saved by the next sweep", async (t) => {
  const { client, post } = setup(t);
  t.mock.method(console, "error", () => {});
  const { seek } = await post();
  const rename = t.mock.method(fs, "renameSync", () => {
    throw new Error("disk full");
  });
  await seeks.cancel({ id: seek.id, memberId: "111", client });
  assert.deepStrictEqual(onDisk(), [seek]);
  // Still failing, then not
  await seeks.expire(client);
  assert.deepStrictEqual(onDisk(), [seek]);
  rename.mock.restore();
  await seeks.expire(client);
  assert.deepStrictEqual(onDisk(), []);
  // With nothing to save, nothing is written
  const write = t.mock.method(fs, "writeFileSync");
  await seeks.expire(client);
  assert.strictEqual(write.mock.callCount(), 0);
});

test("a file that can't be read is kept aside, and there are no seeks", async (t) => {
  for (const bad of ['[{"id":', '{"id":"1"}', "[null]"]) {
    await t.test(bad, async (t) => {
      const { post } = setup(t);
      const logged = t.mock.method(console, "error", () => {});
      fs.writeFileSync(paths.seeksFile(), bad);
      seeks.load();
      assert.deepStrictEqual(seeks.all(), []);
      assert.strictEqual(logged.mock.callCount(), 1);
      const { seek } = await post();
      assert.deepStrictEqual(onDisk(), [seek]);
      const dir = path.dirname(paths.seeksFile());
      const aside = fs
        .readdirSync(dir)
        .filter((name) => name.startsWith("seeks.json.unreadable"));
      assert.strictEqual(aside.length, 1);
      assert.strictEqual(
        fs.readFileSync(path.join(dir, aside[0]), "utf8"),
        bad,
      );
    });
  }
});

test("a seek whose message or channel is gone is dropped, not joined", async (t) => {
  for (const lose of [
    ({ home }) => home.messages.delete("1"),
    ({ channels }) => channels.delete("500"),
  ]) {
    await t.test(async (t) => {
      const world = setup(t);
      const { seek } = await world.post();
      lose(world);
      assert.deepStrictEqual(await world.join(seek.id), UNAVAILABLE);
      assert.deepStrictEqual(world.home.createdThreads, []);
      assert.deepStrictEqual(world.kinds(), ["posted", "gone"]);
      assert.deepStrictEqual(onDisk(), []);
    });
  }
});

test("a seek whose message is gone still cancels and expires", async (t) => {
  const { home, client, kinds, post } = setup(t);
  const logged = t.mock.method(console, "error", () => {});
  const { seek } = await post();
  home.messages.delete(seek.messageId);
  assert.deepStrictEqual(
    await seeks.cancel({ id: seek.id, memberId: "111", client }),
    {},
  );
  const { seek: next } = await post();
  home.messages.delete(next.messageId);
  await seeks.expire(client, next.expiresAt);
  assert.deepStrictEqual(seeks.all(), []);
  assert.deepStrictEqual(kinds(), ["posted", "cancelled", "posted", "expired"]);
  assert.strictEqual(logged.mock.callCount(), 0);
});

test("dropping a seek forgets it, once", async (t) => {
  const { kinds, post, join } = setup(t);
  const { seek } = await post();
  await seeks.drop(seek.id);
  await seeks.drop(seek.id);
  assert.deepStrictEqual(kinds(), ["posted", "gone"]);
  assert.deepStrictEqual(onDisk(), []);
  assert.deepStrictEqual(await join(seek.id), UNAVAILABLE);
});

test("a seek in a channel @everyone can't view is marked not public", async (t) => {
  const { home, post } = setup(t);
  const asked = [];
  home.permissionsFor = (role) => {
    asked.push(role);
    return new PermissionsBitField([]);
  };
  const { seek } = await post();
  assert.strictEqual(seek.isPublic, false);
  // The @everyone role has its guild's id
  assert.deepStrictEqual(asked, ["g1"]);
});

// A press of the seek's button, on the message it was posted as
async function press(world, seek, action, member, module = seeks) {
  const pressed = h.buttonInteraction(
    world.home,
    member,
    `seek:${action}:${seek.id}`,
    await world.message(seek),
  );
  await module.handleButton(pressed, world.client);
  return pressed.calls;
}

const TAKEN = {
  content: "That game was already taken or is gone.",
  ephemeral: true,
};
// What a press on a forgotten seek does to its message
const STRIPPED = ["editReply", { components: [] }];
const STARTING = { content: "That game is being started.", ephemeral: true };

test("Join is acknowledged before the game starts", async (t) => {
  const world = setup(t);
  const { home, post } = world;
  const { seek } = await post();
  const pressed = h.buttonInteraction(home, bob(), `seek:join:${seek.id}`);
  const create = home.threads.create;
  home.threads.create = (options) => {
    pressed.calls.push(["thread"]);
    return create(options);
  };
  await seeks.handleButton(pressed, world.client);
  assert.deepStrictEqual(pressed.calls, [["deferUpdate"], ["thread"]]);
  const [thread] = home.createdThreads;
  assert.strictEqual(util.getGameData({ channel: thread }).player2Id, "222");
});

test("a Join that's too late is told so privately", async (t) => {
  const world = setup(t);
  const { home, post } = world;
  const { seek } = await post();
  await press(world, seek, "join", bob());
  const [thread] = home.createdThreads;
  const posted = [home.sent.length, thread.sent.length];
  assert.deepStrictEqual(await press(world, seek, "join", cy()), [
    ["deferUpdate"],
    STRIPPED,
    ["followUp", TAKEN],
  ]);
  assert.deepStrictEqual([home.sent.length, thread.sent.length], posted);
  assert.strictEqual(home.createdThreads.length, 1);
});

test("the poster pressing Join is told privately it's their own", async (t) => {
  const world = setup(t);
  const { seek } = await world.post();
  assert.deepStrictEqual(await press(world, seek, "join", alice()), [
    ["deferUpdate"],
    ["followUp", { content: "That's your own game", ephemeral: true }],
  ]);
});

test("Cancel by someone else is refused privately, and the seek stays", async (t) => {
  const world = setup(t);
  const { seek } = await world.post();
  assert.deepStrictEqual(await press(world, seek, "cancel", bob()), [
    ["deferUpdate"],
    [
      "followUp",
      { content: "Only whoever posted it can cancel it.", ephemeral: true },
    ],
  ]);
  assert.strictEqual(seeks.get(seek.id), seek);
  assert.strictEqual((await world.message(seek)).components.length, 1);
});

test("Cancel by the poster closes the seek and only acknowledges", async (t) => {
  const world = setup(t);
  const { seek } = await world.post();
  assert.deepStrictEqual(await press(world, seek, "cancel", alice()), [
    ["deferUpdate"],
  ]);
  assert.deepStrictEqual(seeks.all(), []);
  assert.deepStrictEqual(await press(world, seek, "cancel", alice()), [
    ["deferUpdate"],
    STRIPPED,
    ["followUp", TAKEN],
  ]);
});

test(
  "Cancel is acknowledged before the seek's message is edited",
  { timeout: 5000 },
  async (t) => {
    const world = setup(t);
    const { seek } = await world.post();
    const message = await world.message(seek);
    const edit = message.edit;
    let editing;
    const reached = new Promise((resolve) => (editing = resolve));
    let release;
    const held = new Promise((resolve) => (release = resolve));
    message.edit = async (options) => {
      editing();
      await held;
      return edit(options);
    };
    const pressed = h.buttonInteraction(
      world.home,
      alice(),
      `seek:cancel:${seek.id}`,
      message,
    );
    const done = seeks.handleButton(pressed, world.client);
    await reached;
    assert.deepStrictEqual(pressed.calls, [["deferUpdate"]]);
    release();
    await done;
    assert.deepStrictEqual(pressed.calls, [["deferUpdate"]]);
  },
);

test(
  "a Join while the seek's game is starting is told so privately",
  { timeout: 5000 },
  async (t) => {
    const world = setup(t);
    const { home, post } = world;
    const { seek } = await post();
    const create = home.threads.create;
    let making;
    const reached = new Promise((resolve) => (making = resolve));
    let release;
    const held = new Promise((resolve) => (release = resolve));
    home.threads.create = async (options) => {
      making();
      await held;
      return create(options);
    };
    const first = press(world, seek, "join", bob());
    await reached;
    assert.deepStrictEqual(await press(world, seek, "join", cy()), [
      ["deferUpdate"],
      ["followUp", STARTING],
    ]);
    assert.deepStrictEqual(await press(world, seek, "cancel", alice()), [
      ["deferUpdate"],
      ["followUp", STARTING],
    ]);
    // Requests word refusals by the reason, which stays
    assert.deepStrictEqual(
      await seeks.join({ id: seek.id, member: cy(), client: world.client }),
      UNAVAILABLE,
    );
    release();
    await first;
    assert.strictEqual(home.createdThreads.length, 1);
  },
);

test(
  "a Join once the game is saved is told the seek is gone",
  { timeout: 5000 },
  async (t) => {
    const world = setup(t);
    const { seek } = await world.post();
    const message = await world.message(seek);
    let release;
    let editing;
    const reached = new Promise((resolve) => (editing = resolve));
    message.edit = () => {
      editing();
      return new Promise((resolve) => (release = resolve));
    };
    const first = press(world, seek, "join", bob());
    await reached;
    const late = h.buttonInteraction(world.home, cy(), `seek:join:${seek.id}`);
    await seeks.handleButton(late, world.client);
    assert.deepStrictEqual(late.calls, [
      ["deferUpdate"],
      STRIPPED,
      ["followUp", TAKEN],
    ]);
    release();
    await first;
  },
);

test("a forgotten seek's buttons that can't be removed still get an answer", async (t) => {
  const world = setup(t);
  const { seek } = await world.post();
  const pressed = h.buttonInteraction(world.home, cy(), `seek:join:${seek.id}`);
  seeks.messagesDeleted([seek.messageId]);
  pressed.editReply = async () => {
    throw h.discordError(10008);
  };
  await seeks.handleButton(pressed, world.client);
  assert.deepStrictEqual(pressed.calls, [["deferUpdate"], ["followUp", TAKEN]]);
});

test("a press before the seek's post has returned leaves its buttons", async (t) => {
  const world = setup(t);
  const { send } = world.home;
  let pressed;
  // Discord can show the message, and be pressed, before it answers takBot
  world.home.send = async (options) => {
    const [join] = customIds(options.components);
    pressed = h.buttonInteraction(world.home, bob(), join);
    await seeks.handleButton(pressed, world.client);
    return send(options);
  };
  const { seek } = await world.post();
  assert.deepStrictEqual(pressed.calls, [["deferUpdate"], ["followUp", TAKEN]]);
  assert.strictEqual(seeks.get(seek.id), seek);
});

test("an unknown button is ignored", async (t) => {
  const world = setup(t);
  const { seek } = await world.post();
  for (const id of ["other", `seek:take:${seek.id}`, `x:join:${seek.id}`]) {
    const pressed = h.buttonInteraction(world.home, bob(), id);
    await seeks.handleButton(pressed, world.client);
    assert.deepStrictEqual(pressed.calls, []);
  }
  assert.strictEqual(seeks.get(seek.id), seek);
});

test("a deleted seek message drops the seek", async (t) => {
  const world = setup(t);
  const { home, kinds, post } = world;
  const { seek } = await post();
  const { seek: other } = await post(OPTIONS, bob());
  const pressed = h.buttonInteraction(home, cy(), `seek:join:${seek.id}`);
  seeks.messagesDeleted(["unrelated", seek.messageId]);
  assert.deepStrictEqual(seeks.all(), [other]);
  assert.deepStrictEqual(onDisk(), [other]);
  assert.deepStrictEqual(kinds(), ["posted", "posted", "gone"]);
  // A press sent before the message went
  await seeks.handleButton(pressed, world.client);
  assert.deepStrictEqual(pressed.calls, [
    ["deferUpdate"],
    STRIPPED,
    ["followUp", TAKEN],
  ]);
  assert.deepStrictEqual(home.createdThreads, []);
});

test("a deleted channel drops its seeks", async (t) => {
  const { kinds, post } = setup(t);
  const elsewhere = h.fakeChannel("501");
  await post();
  const { seek: other } = await post(OPTIONS, bob(), elsewhere);
  seeks.channelDeleted("500");
  assert.deepStrictEqual(seeks.all(), [other]);
  assert.deepStrictEqual(kinds(), ["posted", "posted", "gone"]);
});

// Don't leave a real timer behind; returns those asked for
function fakeIntervals(t) {
  const intervals = [];
  t.mock.method(global, "setInterval", (run, delay) => {
    const interval = { run, delay, isUnrefed: false };
    intervals.push(interval);
    return { unref: () => (interval.isUnrefed = true) };
  });
  return intervals;
}

test("after a restart, the button on an old seek still works", async (t) => {
  fakeIntervals(t);
  const world = setup(t);
  const { seek } = await world.post();
  const fresh = restarted();
  await fresh.start(world.client);
  assert.deepStrictEqual(await press(world, seek, "join", bob(), fresh), [
    ["deferUpdate"],
  ]);
  assert.strictEqual(world.home.createdThreads.length, 1);
  assert.deepStrictEqual(onDisk(), []);
});

test("a seek that expired while takBot was down is closed at start", async (t) => {
  fakeIntervals(t);
  const world = setup(t);
  const { seek } = await world.post();
  t.mock.method(Date, "now", () => seek.expiresAt);
  const fresh = restarted();
  await fresh.start(world.client);
  const { content, components } = await world.message(seek);
  assert.strictEqual(content, "Alice's open game expired.");
  assert.deepStrictEqual(components, []);
  assert.deepStrictEqual(onDisk(), []);
  assert.deepStrictEqual(await press(world, seek, "join", bob(), fresh), [
    ["deferUpdate"],
    STRIPPED,
    ["followUp", TAKEN],
  ]);
});

test("at start, a seek whose message can't be joined from is dropped", async (t) => {
  for (const [name, lose] of [
    ["message deleted", ({ home }) => home.messages.delete("1")],
    ["channel deleted", ({ channels }) => channels.delete("500")],
    [
      "buttons gone",
      async (world, seek) =>
        (await world.message(seek)).edit({ components: [] }),
    ],
  ]) {
    await t.test(name, async (t) => {
      fakeIntervals(t);
      const world = setup(t);
      const { seek } = await world.post();
      await lose(world, seek);
      await seeks.start(world.client);
      assert.deepStrictEqual(seeks.all(), []);
      assert.deepStrictEqual(onDisk(), []);
      assert.deepStrictEqual(world.kinds(), ["posted", "gone"]);
      // and its poster can post again
      assert.strictEqual(seeks.openFor("g1", "111"), undefined);
    });
  }
});

test("at start, a seek that can't be checked is kept, and the rest are checked", async (t) => {
  fakeIntervals(t);
  const world = setup(t);
  const { home, client } = world;
  const logged = t.mock.method(console, "error", () => {});
  const { seek } = await world.post();
  await world.post(OPTIONS, bob());
  home.messages.delete("2");
  const fetch = home.messages.fetch;
  home.messages.fetch = async (id) => {
    if (id === "1") throw h.discordError(50001);
    return fetch(id);
  };
  await seeks.start(client);
  assert.deepStrictEqual(seeks.all(), [seek]);
  assert.strictEqual(logged.mock.callCount(), 1);
});

test("seeks expire hourly, on a timer that doesn't keep takBot up", async (t) => {
  const intervals = fakeIntervals(t);
  const world = setup(t);
  await seeks.start(world.client);
  assert.strictEqual(intervals.length, 1);
  assert.strictEqual(intervals[0].delay, 36e5);
  assert.strictEqual(intervals[0].isUnrefed, true);
  const { seek } = await world.post();
  t.mock.method(Date, "now", () => seek.expiresAt);
  await intervals[0].run();
  assert.deepStrictEqual(seeks.all(), []);
});

// bot.js with a stand-in client, which never logs in, and no token
function loadBot(t) {
  const client = Object.assign(new EventEmitter(), {
    login() {},
    user: { tag: "takBot" },
  });
  t.mock.method(util, "createClient", () => client);
  const load = Module._load;
  t.mock.method(Module, "_load", function (request, ...rest) {
    if (request === "./auth.json") return {};
    return load.call(this, request, ...rest);
  });
  t.mock.method(mirror, "start", () => {});
  t.mock.method(console, "log", () => {});
  const others = process.listeners("unhandledRejection");
  t.after(() => {
    for (const listener of process.listeners("unhandledRejection")) {
      if (!others.includes(listener)) {
        process.off("unhandledRejection", listener);
      }
    }
    delete require.cache[require.resolve("../bot")];
  });
  require("../bot");
  return client;
}

const interaction = (pressed) =>
  Object.assign(pressed, {
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
  });

test("bot.js wires up seeks: buttons, deletions and start", async (t) => {
  const intervals = fakeIntervals(t);
  const world = setup(t);
  const { home, post, message } = world;
  const { seek } = await post();
  const { seek: second } = await post(OPTIONS, bob());
  const { seek: third } = await post(OPTIONS, cy());
  const elsewhere = h.fakeChannel("501");
  world.channels.set("501", elsewhere);
  await post(OPTIONS, h.fakeMember("444", "Dee"), elsewhere);

  seeks.drop(seek.id);
  // Loaded before anything can arrive
  const load = t.mock.method(seeks, "load");
  const client = loadBot(t);
  assert.strictEqual(load.mock.callCount(), 1);

  const events = require("discord.js").Events;
  client.emit(events.ClientReady);
  await new Promise(setImmediate);
  assert.strictEqual(intervals.length, 1);

  client.emit(events.MessageDelete, { id: second.messageId });
  assert.strictEqual(seeks.get(second.id), undefined);
  client.emit(
    events.MessageBulkDelete,
    new Map([[third.messageId, { id: third.messageId }]]),
  );
  assert.strictEqual(seeks.get(third.id), undefined);
  client.emit(events.ChannelDelete, elsewhere);
  assert.strictEqual(seeks.all().length, 0);

  const { seek: last } = await post();
  const pressed = interaction(
    h.buttonInteraction(home, bob(), `seek:join:${last.id}`),
  );
  client.channels = world.client.channels;
  const [listener] = client.listeners(events.InteractionCreate);
  await listener(pressed);
  assert.deepStrictEqual(pressed.calls, [["deferUpdate"]]);
  assert.strictEqual((await message(last)).components.length, 0);

  const other = interaction(h.buttonInteraction(home, bob(), "other"));
  await listener(other);
  assert.deepStrictEqual(other.calls, []);

  const { seek: again } = await post();
  client.emit(events.ThreadDelete, home);
  assert.strictEqual(seeks.get(again.id), undefined);
});

const HOUR = 36e5;
const PINGED = { parse: [], roles: ["123"] };

// setup(), with the ping role set and the server having it
function pingSetup(t) {
  const world = setup(t);
  seeks.setPingRole("123");
  t.after(() => seeks.setPingRole(null));
  world.home.guild.roles = { cache: new Map([["123", {}]]) };
  const postAt = (now, member = alice(), channel = world.home) =>
    seeks.post({ channel, member, params: OPTIONS, now });
  // Posted and then cancelled, so that the poster can post again. Returns
  // whether the post pinged.
  const pingsAt = async (now, member = alice()) => {
    const { seek } = await postAt(now, member);
    const pinged = world.home.sent.at(-1).content.includes("<@&123>");
    await seeks.cancel({
      id: seek.id,
      memberId: member.id,
      client: world.client,
    });
    return pinged;
  };
  return { ...world, postAt, pingsAt };
}

const PLAIN = "Alice is looking for a game: 5x5, komi 2, white";

test("without a ping role a seek's post is what it was", async (t) => {
  const { home, post } = setup(t);
  await post();
  const [{ content, allowedMentions }] = home.sent;
  assert.deepStrictEqual(
    { content, allowedMentions },
    { content: PLAIN, allowedMentions: { parse: [] } },
  );
});

test("a seek's post pings the role, and only the role", async (t) => {
  const { home, post } = pingSetup(t);
  await post();
  const [{ content, allowedMentions }] = home.sent;
  assert.strictEqual(content, `${PLAIN} <@&123>`);
  assert.deepStrictEqual(allowedMentions, PINGED);
});

test("a ping role that is the server's own id is never mentioned", async (t) => {
  const { home, post } = pingSetup(t);
  // The @everyone role has its guild's id, and is among its roles
  home.guild.id = "123";
  await post();
  const [{ content, allowedMentions }] = home.sent;
  assert.strictEqual(content, PLAIN);
  assert.deepStrictEqual(allowedMentions, { parse: [] });
});

test("a second seek within the hour isn't pinged; one after it is", async (t) => {
  const { home, pingsAt } = pingSetup(t);
  const now = Date.now();
  assert.strictEqual(await pingsAt(now), true);
  assert.strictEqual(await pingsAt(now + HOUR - 1), false);
  assert.deepStrictEqual(home.sent.at(-1).allowedMentions, { parse: [] });
  // Counted from the last ping, not from the post that went without one
  assert.strictEqual(await pingsAt(now + HOUR), true);
  assert.deepStrictEqual(home.sent.at(-1).allowedMentions, PINGED);
});

test("one poster's cooldown isn't another's", async (t) => {
  const { pingsAt } = pingSetup(t);
  const now = Date.now();
  assert.strictEqual(await pingsAt(now, alice()), true);
  assert.strictEqual(await pingsAt(now + 1, bob()), true);
  assert.strictEqual(await pingsAt(now + 2, alice()), false);
});

test("a poster's cooldown in one server isn't theirs in another", async (t) => {
  const { home, postAt } = pingSetup(t);
  const other = h.fakeChannel("501", "tak-challenges");
  other.guildId = "g2";
  other.guild = home.guild;
  const now = Date.now();
  await postAt(now);
  await postAt(now + 1, alice(), other);
  assert.deepStrictEqual(other.sent[0].allowedMentions, PINGED);
});

test("a post that fails doesn't start the cooldown", async (t) => {
  const { home, pingsAt, postAt } = pingSetup(t);
  t.mock.method(console, "error", () => {});
  const { send } = home;
  home.send = async () => {
    throw h.discordError(50013);
  };
  const now = Date.now();
  await postAt(now);
  home.send = send;
  assert.strictEqual(await pingsAt(now + 1), true);
});

test("a role the server doesn't have isn't mentioned", async (t) => {
  const { home, post } = pingSetup(t);
  home.guild.roles.cache.clear();
  const { seek } = await post();
  assert.ok(seek);
  const [{ content, allowedMentions }] = home.sent;
  assert.strictEqual(content, PLAIN);
  assert.deepStrictEqual(allowedMentions, { parse: [] });
});

test("the closed message doesn't carry the role", async (t) => {
  const { client, join, message, post } = pingSetup(t);
  const cancelled = (await post()).seek;
  await seeks.cancel({ id: cancelled.id, memberId: "111", client });
  const joined = (await post(OPTIONS, bob())).seek;
  await join(joined.id, cy());
  const expired = (await post(OPTIONS, cy())).seek;
  await seeks.expire(client, expired.expiresAt);
  for (const seek of [cancelled, joined, expired]) {
    const { content, edits } = await message(seek);
    assert.strictEqual(edits.length, 1);
    assert.ok(!content.includes("<@&"), content);
    assert.deepStrictEqual(edits[0].allowedMentions, { parse: [] });
  }
});
